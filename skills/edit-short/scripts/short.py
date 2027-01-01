#!/usr/bin/env python3
"""Makes vertical shorts with captions, offline. Run setup.sh first.

  short.py COMMAND --help shows the options of each command.
"""
import argparse
import ast
import hashlib
import json
import os
import re
import statistics
import subprocess
import sys
from pathlib import Path

HOME = Path(os.environ.get("EDIT_SHORT_HOME") or Path.home() / ".local/share/edit-short")
KIT = HOME / "kit/plugins/vibe-editing"
SKILLS = KIT / "skills"
VENV = HOME / "venv"
MODEL = HOME / "model"

# Use the installed Python, whichever one started this script.
if Path(sys.prefix).resolve() != VENV.resolve():
    if not (VENV / "bin/python").exists():
        sys.exit("Not installed yet. Run: bash " + str(Path(__file__).resolve().parent / "setup.sh"))
    os.execv(str(VENV / "bin/python"), [str(VENV / "bin/python"), *sys.argv])

os.environ["PATH"] = f"{VENV / 'bin'}:{os.environ['PATH']}"
os.environ["VIBE_OFFLINE"] = "1"
os.environ["VIBE_PIPELINE_ROOT"] = str(KIT)
os.environ["VIBE_MLX_MODEL"] = str(MODEL)
os.environ["VIBE_ASR_CACHE"] = str(HOME / "cache")
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["OPENCV_LOG_LEVEL"] = "ERROR"

import numpy as np  # noqa: E402

RATE = 16000
# Whisper tidies speech: it drops "um" and "uh". This prompt makes it write them down.
HESITATIONS = "Um, uh, you know, so, uh."
# The kit lowercases these. May, March and August are left out because they are also other words.
CAPITALS = ("Monday Tuesday Wednesday Thursday Friday Saturday Sunday January February April June July September "
            "October November December").split()
LEVELS = {
    "strong": {"w": "strong"},
    "key": {"w": "emphasis", "s": "emph"},
    "peak": {"w": "payoff", "s": "peak"},
}


def run(*cmd, **kw):
    r = subprocess.run([str(c) for c in cmd], capture_output=True, text=True, **kw)
    if r.returncode:
        sys.exit(f"{Path(str(cmd[0])).name} failed:\n{(r.stderr or r.stdout)[-1500:]}")
    return r


def load(path):
    try:
        return json.loads(Path(path).read_text())
    except FileNotFoundError:
        sys.exit(f"Not found: {path}")
    except ValueError as e:
        sys.exit(f"{path} is not valid JSON: {e}")


def save(path, data):
    Path(path).write_text(json.dumps(data, indent=1, ensure_ascii=False))


def find_settings(folder, given=None):
    """The user's shorts.json: the one the short was started with, or the nearest one above its folder."""
    if not given and (folder / "manifest.json").exists():
        given = load(folder / "manifest.json").get("settings")
    path = Path(given).resolve() if given else next(
        (p / "shorts.json" for p in [folder, *folder.parents] if (p / "shorts.json").exists()), None)
    if not path:
        sys.exit("No shorts.json in this folder or any folder above it. Copy settings.example.json there "
                 "as shorts.json and ask the setup questions in settings.md.")
    base = load(Path(__file__).resolve().parents[1] / "settings.example.json")
    mine = load(path)
    unknown = [k for k in mine if k not in base] + [f"captions.{k}" for k in mine.get("captions", {}) if k not in base["captions"]]
    if unknown:
        sys.exit(f"{path} has settings this version doesn't know: {', '.join(unknown)}")
    settings = {**base, **mine, "captions": {**base["captions"], **mine.get("captions", {})}}
    settings["_path"] = path
    return settings


def probe(path):
    if not Path(path).exists():
        sys.exit(f"Not found: {path}")
    d = json.loads(run("ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", path).stdout)
    v = next((s for s in d["streams"] if s["codec_type"] == "video"), None)
    a = next((s for s in d["streams"] if s["codec_type"] == "audio"), None)
    info = {"seconds": float(d["format"]["duration"]), "audio": bool(a), "video": bool(v)}
    if v:
        ratio = lambda x: (lambda n, m: n / m if m else 0.0)(*map(float, x.split("/")))
        turn = next((int(s["rotation"]) for s in v.get("side_data_list", []) if "rotation" in s), 0)
        w, h = v["width"], v["height"]
        if turn % 180:
            w, h = h, w
        info.update(width=w, height=h, rotation=turn, fps=ratio(v["avg_frame_rate"]), nominal=ratio(v["r_frame_rate"]),
                    transfer=v.get("color_transfer", "unknown"), primaries=v.get("color_primaries", "unknown"))
        info["hdr"] = info["transfer"] in ("arib-std-b67", "smpte2084")
        info["uneven"] = abs(info["fps"] - info["nominal"]) > 0.01
    return info


def audio(path, start=None, end=None):
    cut = [] if start is None else ["-ss", f"{start}"]
    length = [] if end is None else ["-t", f"{end - (start or 0)}"]
    r = subprocess.run(["ffmpeg", "-v", "error", *cut, "-i", str(path), *length, "-vn", "-ac", "1", "-ar", str(RATE),
                        "-f", "f32le", "-"], capture_output=True)
    if r.returncode:
        sys.exit(r.stderr.decode()[-800:])
    return np.frombuffer(r.stdout, np.float32)


def hear(x, language, hesitations=False):
    import mlx_whisper
    return mlx_whisper.transcribe(x, path_or_hf_repo=str(MODEL), word_timestamps=True, language=language,
                                  condition_on_previous_text=False,
                                  initial_prompt=HESITATIONS if hesitations else None)


def words_of(result, offset=0.0):
    return [{"word": w["word"].strip(), "start": round(float(w["start"]) + offset, 3), "end": round(float(w["end"]) + offset, 3)}
            for s in result["segments"] for w in s.get("words", [])]


def db(x):
    return 20 * np.log10(np.sqrt(np.mean(x ** 2)) + 1e-6) if len(x) else -120.0


def speech_level(x):
    """The loudness of the voice, in dB: what the loudest tenth of the recording reaches."""
    n = int(RATE * 0.02)
    return float(np.percentile([db(x[i:i + n]) for i in range(0, len(x) - n + 1, n)], 90))


def project(folder):
    folder = Path(folder).resolve()
    return folder, load(folder / "manifest.json"), folder / "10_WORK"


# --- commands -------------------------------------------------------------------------------------

def cmd_inspect(a):
    for f in a.files:
        i = probe(f)
        print(f"{f}\n  {i['seconds']:.1f}s", "" if i["audio"] else "  NO SOUND", end="")
        if not i["video"]:
            print("  sound only"); continue
        print(f"  {i['width']}x{i['height']}  {i['fps']:.3f} fps  color {i['transfer']}")
        needs = [n for n, on in (("HDR color", i["hdr"]), ("an uneven frame rate", i["uneven"])) if on]
        shape = "vertical" if i["height"] > i["width"] else "wide"
        print(f"  Shape: {shape}.", f"Has {' and '.join(needs)}: run prepare first." if needs else "Ready to use.")


def cmd_prepare(a):
    src, out = Path(a.file), Path(a.out)
    i = probe(src)
    if out.suffix != ".mov":
        sys.exit("The output must end in .mov")
    sound = out.with_suffix(".wav")
    if out.exists() or sound.exists():
        sys.exit(f"{out} or its .wav exists already.")
    steady = out.with_name(out.stem + "_steady.mov") if i["hdr"] else out
    print("Making the frame rate steady..." + (" Then the color." if i["hdr"] else ""), flush=True)
    color = (["-profile:v", "main10", "-pix_fmt", "p010le", "-color_primaries", "bt2020", "-color_trc", i["transfer"],
              "-colorspace", "bt2020nc"] if i["hdr"] else ["-pix_fmt", "yuv420p"])
    # The rotation flag must survive: macOS shrinks a 4K video that is stored upright.
    run("ffmpeg", "-n", "-v", "error", "-hwaccel", "videotoolbox", "-noautorotate", "-i", src, "-map", "0:v:0", "-vf", f"fps={a.fps}",
        "-c:v", "hevc_videotoolbox", "-b:v", "90M" if max(i["width"], i["height"]) > 1920 else "30M", "-tag:v", "hvc1", *color, steady)
    run("ffmpeg", "-n", "-v", "error", "-i", src, "-map", "0:a:0", "-ar", "48000", "-c:a", "pcm_s24le", sound)
    if i["hdr"]:
        # macOS converts phone HDR the way the phone shows it. ffmpeg's tone mappers look washed out or too dark.
        preset = "Preset3840x2160" if max(i["width"], i["height"]) > 1920 else "Preset1920x1080"
        run("/usr/bin/avconvert", "-s", steady, "-o", out, "-p", preset)
        steady.unlink()
    o = probe(out)
    bad = []
    if o["hdr"]:
        bad.append("the color is still HDR")
    if o["uneven"] or abs(o["fps"] - a.fps) > 0.05:
        bad.append(f"the frame rate is {o['fps']:.2f}, not {a.fps}")
    if (o["width"], o["height"]) != (i["width"], i["height"]):
        bad.append(f"the size changed from {i['width']}x{i['height']} to {o['width']}x{o['height']}")
    if abs(o["seconds"] - i["seconds"]) > 0.2:
        bad.append(f"the length changed from {i['seconds']:.2f}s to {o['seconds']:.2f}s")
    print(f"Video: {out}\nSound: {sound}\n  {o['width']}x{o['height']}  {o['fps']:.3f} fps  {o['seconds']:.2f}s  color {o['transfer']}")
    if bad:
        sys.exit("PROBLEM: " + "; ".join(bad))


def cmd_transcribe(a):
    x = audio(a.file, a.start, a.end)
    r = hear(x, a.language, a.hesitations)
    words = words_of(r, a.start or 0.0)
    save(a.out, {"words": words})
    lines = []
    for s in r["segments"]:
        t = s["start"] + (a.start or 0)
        lines.append(f"[{int(t // 60):02d}:{t % 60:05.2f} = {t:.2f}] {s['text'].strip()}")
    Path(a.out).with_suffix(".txt").write_text("\n".join(lines) + "\n")
    print(f"{len(words)} words: {a.out}\nReadable: {Path(a.out).with_suffix('.txt')}")


def cmd_new(a):
    folder = Path(a.folder).resolve()
    if (folder / "manifest.json").exists():
        sys.exit(f"{folder} is already a short.")
    settings = find_settings(folder, a.settings)
    if not re.fullmatch(r"[A-Za-z0-9-]+", a.title):
        sys.exit("The title becomes the file name. Use only letters, numbers and hyphens.")
    video, sound = Path(a.video).resolve(), Path(a.audio or a.video).resolve()
    i = probe(video)
    if i["hdr"] or i["uneven"]:
        sys.exit("This video has HDR color or an uneven frame rate. Run prepare on it first.")
    vertical = i["height"] > i["width"]
    if vertical and abs(i["width"] / i["height"] - 9 / 16) > 0.01:
        sys.exit(f"{i['width']}x{i['height']} is vertical but not 9:16. Crop it first.")
    for sub in ("10_WORK", "20_DELIVER"):
        (folder / sub).mkdir(parents=True, exist_ok=True)
    stages = {"cut": {"source_video": str(video), "source_audio": str(sound), "spec": "10_WORK/cuts.json", "snap_silence": False}}
    if vertical:
        stages["grade"] = {"filter": "scale=1080:1920:flags=lanczos,setsar=1"}
    else:
        stages["reframe"] = {"preset": settings["wide_framing"], "res": "1080", "scene_split": True}
        stages["grade"] = {"filter": "null"}
    stages["captions"] = {"preset": str(folder / "10_WORK/caption_style.json"), "no_layout": True,
                          "words": "10_WORK/clip_words.json", "director": "10_WORK/director.json"}
    stages["mix"] = {"music": settings["music"], "voice_lufs": settings["voice_lufs"], "limiter": 0.7}
    stages["leadfix"] = {"head_trim": 0.0}
    save(folder / "manifest.json", {"title": a.title, "settings": str(settings["_path"]), "pipeline": "portrait" if vertical else "single", "stages": stages,
                                    "output": {"name": f"{settings['name_prefix']}{a.title}_V1.mp4", "dir": "20_DELIVER"}})
    save(folder / "10_WORK/cuts.json", {"segments": []})
    print(f"{folder}\nNext: write the pieces to keep into 10_WORK/cuts.json")


def cmd_levels(a):
    x = audio(a.file, a.start, a.end)
    n = int(RATE * 0.05)
    print(" ".join(f"{a.start + i / RATE:.2f}:{db(x[i:i + n]):.0f}" for i in range(0, len(x) - n + 1, n)))


def cmd_listen(a):
    parts = []
    for p in a.pieces:
        start, end = map(float, p.split("-"))
        parts.append(audio(a.file, start, end))
    quiet = np.zeros(int(RATE * 0.3), np.float32)
    x = np.concatenate([quiet, *parts, quiet])
    print("plain:           ", hear(x, a.language)["text"].strip())
    print("with hesitations:", hear(x, a.language, True)["text"].strip())


def cut_segments(folder):
    segs = load(folder / "10_WORK/cuts.json").get("segments", [])
    if not segs:
        sys.exit("10_WORK/cuts.json has no segments yet.")
    for s in segs:
        if s["out"] - s["in"] < 0.2:
            sys.exit(f"The piece {s['in']}-{s['out']} is too short or backwards.")
    return segs


def cut_engine():
    sys.path.insert(0, str(SKILLS / "render"))
    import engine
    return engine


def cut_file(folder, manifest, make=False):
    """Path of the cut that matches cuts.json. With make, render it first if it isn't there."""
    engine = cut_engine()
    stage, cfg = engine.load_stage("cut"), manifest["stages"]["cut"]
    parts = {"stage": "cut", "version": getattr(stage, "VERSION", "0"),
             "config": engine.hash_config_with_refs(cfg, folder), "upstream": "ROOT"}
    key = engine.hash_json(parts)
    out = folder / f"10_WORK/stages/cut/{key}.mp4"
    if make and not engine._valid_mp4(out):
        out.parent.mkdir(parents=True, exist_ok=True)
        result = stage.run(work_dir=folder / "10_WORK", config=cfg, inputs={}, inputs_meta={}, project=folder,
                           manifest=manifest, out_path=out)
        save(out.with_suffix(".meta.json"), {"stage": "cut", "cache_key": key, "key_components": parts, "config": cfg,
                                             "meta": result["meta"]})
    return out


def cmd_cut(a):
    folder, manifest, work = project(a.folder)
    settings = find_settings(folder)
    segs = cut_segments(folder)
    cut = cut_file(folder, manifest, make=True)
    words = words_of(hear(audio(cut), settings["language"]))
    save(work / "cut_words.json", {"cut": cut.name, "words": words})
    length = sum(s["out"] - s["in"] for s in segs)
    print(f"\n{cut}\n{length:.1f}s" + (f"  LONGER than max_seconds ({settings['max_seconds']})" if length > settings["max_seconds"] else ""))
    print(" ".join(f"{i}:{w['word']}" for i, w in enumerate(words)))


def frames(path, start, count, crop=None):
    """Small gray frames from start on, as the kit's checker sees them. crop is the part that the viewer gets: width, height, x, y."""
    w, h = 240, 427
    part = "crop={}:{}:{}:{},".format(*crop) if crop else ""
    r = subprocess.run(["ffmpeg", "-v", "error", "-ss", f"{max(0, start - 0.001):.4f}", "-i", str(path), "-vf", f"{part}scale={w}:{h}",
                        "-frames:v", str(count), "-pix_fmt", "gray", "-f", "rawvideo", "-"], capture_output=True)
    data = np.frombuffer(r.stdout, np.uint8)
    return data[:len(data) // (w * h) * w * h].reshape(-1, h, w).astype(np.int16)


def difference(a, b):
    return float(np.abs(a - b).mean())


def viewer_crop(video, info, manifest, s, e):
    """The part of a wide picture that the kit will show around this join. It follows the same rules as the kit's
    qa_reframe_v2.py: one still crop for each camera angle, centered on the middle position of the face."""
    cfg = manifest["stages"].get("reframe")
    if not cfg:
        return None
    import cv2
    scripts = SKILLS / "horizontal-to-vertical/scripts"
    tree = ast.parse((scripts / "qa_reframe_v2.py").read_text())
    preset = next(ast.literal_eval(n.value) for n in tree.body
                  if isinstance(n, ast.Assign) and getattr(n.targets[0], "id", "") == "PRESETS")[cfg["preset"]]
    zoom, eye = cfg.get("zoom") or preset["zoom"], cfg.get("eye_y") or preset["eye_y"]
    rx0, ry0, rx1, ry1 = cfg.get("roi") or preset["roi"]
    W, H = info["width"], info["height"]
    w, h = 1280, round(H * 1280 / W)
    find = cv2.FaceDetectorYN.create(str(scripts / "yunet.onnx"), "", (w, h), 0.3, 0.3, 5000)
    xs, ys = [], []
    # Up to four seconds on both sides, but only the angle that is on screen at the join.
    for start, end, at in ((max(s["in"], s["out"] - 4), s["out"], -1), (e["in"], min(e["out"], e["in"] + 4), 0)):
        r = subprocess.run(["ffmpeg", "-v", "error", "-ss", f"{start:.3f}", "-t", f"{end - start:.3f}", "-i", str(video), "-vf",
                            f"fps=5,scale={w}:{h}", "-pix_fmt", "bgr24", "-f", "rawvideo", "-"], capture_output=True)
        shots = np.frombuffer(r.stdout, np.uint8)
        shots = shots[:len(shots) // (w * h * 3) * w * h * 3].reshape(-1, h, w, 3)
        for shot in shots:
            if difference(shot[::8, ::8].astype(np.int16), shots[at][::8, ::8].astype(np.int16)) > 40:
                continue
            faces = find.detect(np.ascontiguousarray(shot))[1]
            faces = [f for f in (faces if faces is not None else []) if f[-1] >= 0.5
                     and rx0 * w <= f[0] + f[2] / 2 <= rx1 * w and ry0 * h <= f[1] + f[3] / 2 <= ry1 * h]
            if faces:
                f = max(faces, key=lambda f: f[2] * f[3] * f[-1])
                xs.append((f[0] + f[2] / 2) * W / w)
                ys.append((f[5] + f[7]) / 2 * W / w)
    ch = min(H, round(H / zoom))
    cw = min(W, round(ch * 9 / 16))
    x = statistics.median(xs) if xs else (rx0 + rx1) / 2 * W
    y = statistics.median(ys) if ys else (ry0 + ry1) / 2 * H
    return cw, ch, int(max(0, min(W - cw, x - cw / 2))), int(max(0, min(H - ch, y - eye * ch)))


def cmd_seams(a):
    """For every cut, look for the two moments in the pause where the picture matches best."""
    folder, manifest, work = project(a.folder)
    segs = cut_segments(folder)
    changed = False
    for n, (s, e) in enumerate(zip(segs, segs[1:]), 1):
        video = s.get("source_video") or manifest["stages"]["cut"]["source_video"]
        other = e.get("source_video") or manifest["stages"]["cut"]["source_video"]
        sound = s.get("source_audio") or manifest["stages"]["cut"]["source_audio"]
        if video != other:
            print(f"{n}. {s['out']:.2f} -> {e['in']:.2f}  different cameras, nothing to match"); continue
        video, sound = folder / video, folder / sound
        info = probe(video)
        fps = info["fps"]
        whole_a, whole_b = frames(video, s["out"] - 0.1, 1), frames(video, e["in"] + 0.1, 1)
        if len(whole_a) and len(whole_b) and difference(whole_a[0], whole_b[0]) > 40:
            print(f"{n}. {s['out']:.3f} -> {e['in']:.3f}  a different shot, nothing to match"); continue
        crop = viewer_crop(video, info, manifest, s, e)
        win = int(RATE * 0.02)
        # Stay inside the pause: walk from each cut point until someone speaks.
        x1, x2 = audio(sound, max(0, s["out"] - 0.6), s["out"] + 0.6), audio(sound, max(0, e["in"] - 0.6), e["in"] + 0.6)
        quiet1 = [db(x1[i:i + win]) < a.quiet for i in range(0, len(x1) - win + 1, win)]
        quiet2 = [db(x2[i:i + win]) < a.quiet for i in range(0, len(x2) - win + 1, win)]
        o1, o2 = max(0, s["out"] - 0.6), max(0, e["in"] - 0.6)

        def span(quiet, origin, at):
            k = min(len(quiet) - 1, max(0, int((at - origin) / 0.02)))
            if not quiet[k]:
                k = next((j for d in range(6) for j in (k - d, k + d) if 0 <= j < len(quiet) and quiet[j]), None)
                if k is None:
                    return at, at
            lo = hi = k
            while lo > 0 and quiet[lo - 1]:
                lo -= 1
            while hi < len(quiet) - 1 and quiet[hi + 1]:
                hi += 1
            return origin + lo * 0.02, origin + (hi + 1) * 0.02

        out_lo, out_hi = span(quiet1, o1, s["out"])
        in_lo, in_hi = span(quiet2, o2, e["in"])
        # Word ends are softer than the level threshold shows, so keep a margin on both sides.
        outs = [t for t in np.arange(out_lo + 0.10, out_hi, 1 / fps)] or [s["out"]]
        ins = [t for t in np.arange(in_lo, in_hi - 0.04, 1 / fps)] or [e["in"]]
        # A join shows at the join itself, or a moment later. The kit's checker looks 0.10 s before and after it.
        # near is that distance in frames, and far is how long the picture must stay free of other cuts.
        near, far = max(1, round(0.1 * fps)), max(3, round(0.3 * fps))
        before = frames(video, outs[0] - far / fps, len(outs) + far, crop)
        after = frames(video, ins[0], len(ins) + far, crop)
        last, first = frames(video, s["out"] - far / fps, far, crop), frames(video, e["in"], far, crop)
        if len(before) <= far or len(after) <= far or len(last) < far or len(first) < far:
            print(f"{n}. {s['out']:.2f} -> {e['in']:.2f}  could not read frames"); continue

        def jump(x, y):
            return max(difference(x[-1], y[0]), difference(x[-near], y[min(near, len(y) - 1)]))

        def steps(x):
            return [difference(x[i], x[i + 1]) for i in range(len(x) - 1)]

        now = jump(last, first)
        own = []  # cuts that the recording already has, next to this join
        own += [s["out"] - (far - 1 - i) / fps for i, d in enumerate(steps(last)) if d > 10]
        own += [e["in"] + (i + 1) / fps for i, d in enumerate(steps(first)) if d > 10]
        steps_before, steps_after = steps(before), steps(after)
        best = None
        for i, t_out in enumerate(outs[:len(before) - far]):
            if max(steps_before[i:i + far - 1]) > 10:
                continue
            for j, t_in in enumerate(ins[:len(after) - far]):
                pause = (t_out - out_lo) + (in_hi - t_in)
                if not 0.12 <= pause <= a.max_pause or (e["in"] >= s["out"] and t_in <= t_out):
                    continue  # too tight, too long, or it would play a moment twice
                if max(steps_after[j:j + far - 1]) > 10:
                    continue
                d = jump(before[i:i + far], after[j:j + far])
                if best is None or d < best[0]:
                    best = (d, t_out, t_in, pause)
        line = f"{n}. {s['out']:.3f} -> {e['in']:.3f}  difference {now:.1f}"
        if own:
            line += f"  THE RECORDING HAS ITS OWN CUT at {', '.join(f'{t:.2f}' for t in own)}"
        if best and (best[0] < now - 0.5 or own and best[0] <= 14):
            line += f"   better: {best[1]:.3f} -> {best[2]:.3f}  difference {best[0]:.1f}, pause {best[3]:.2f}s"
            if a.apply and (now > a.good or own):
                s["out"], e["in"] = round(best[1], 3), round(best[2], 3)
                changed = True
                line += "  APPLIED"
                now = best[0]
        if now > 14:
            line += "  STILL A VISIBLE JUMP"
        print(line)
    print("Under 8 is hard to see. Over 14 is a visible jump.")
    if changed:
        data = load(work / "cuts.json")
        data["segments"] = segs
        save(work / "cuts.json", data)
        print("cuts.json changed. Run cut again.")


def check_fonts(fonts, names, work):
    """A font that isn't found is silently swapped for another one. Ask for each name, and for one that can't exist."""
    test = work / "font_test.ass"
    asked = [*names, "No Such Font 0000"]
    look = "60,&H00FFFFFF,&H0,&H0,&H0,0,0,0,0,100,100,0,0,1,0,0,2,0,0,0,1"
    test.write_text("[Script Info]\nScriptType: v4.00+\nPlayResX: 400\nPlayResY: 400\n\n[V4+ Styles]\n"
                    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, "
                    "StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n"
                    + "".join(f"Style: S{i},{n},{look}\n" for i, n in enumerate(asked))
                    + "\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
                    + "".join(f"Dialogue: 0,0:00:00.00,0:00:05.00,S{i},,0,0,0,,Abc\n" for i in range(len(asked))))
    log = subprocess.run(["ffmpeg", "-v", "verbose", "-f", "lavfi", "-i", "color=s=400x400:d=0.1", "-vf",
                          f"ass=font_test.ass:fontsdir='{fonts}'", "-frames:v", "1", "-f", "null", "-"],
                         capture_output=True, text=True, cwd=work).stderr
    test.unlink()
    got = dict(re.findall(r"fontselect: \((.+?), \d+, \d+\) -> (.+)", log))
    if asked[-1] not in got:
        sys.exit("Could not test the caption fonts:\n" + log[-800:])
    lost = [n for n in names if got.get(n) in (None, got[asked[-1]])]
    if lost:
        sys.exit(f"Caption font not found: {', '.join(lost)}. Looked in {fonts}. Use the full or PostScript name from Font Book.")


def caption_style(settings, folder):
    """The kit's caption style with the user's choices on top."""
    c = settings["captions"]
    p = load(SKILLS / "caption-clips/presets/spice.json")
    p["fonts_dir"] = str(SKILLS / "caption-clips/fonts/free_font")
    p["font_size_px"] = c["size"]
    p["layout"]["y_percent_from_top"] = c["height_percent"]
    p["colors"] = {"speaker": c["color"], "guest": c["second_speaker_color"]}
    # Only the words named in captions.json stand out. The kit would also pick words by itself.
    p["auto_emphasis"] = {}
    if c["highlight_color"]:
        p["weight_colors"] = {"emphasis": c["highlight_color"], "payoff": c["highlight_color"]}
    f = c["font"]
    if f:
        fonts = Path(f["folder"]).expanduser()
        fonts = fonts if fonts.is_absolute() else settings["_path"].parent / fonts
        if not (fonts / f["measure_file"]).exists():
            sys.exit(f"Font file not found: {fonts / f['measure_file']}")
        p["fonts_dir"], p["measure_font"] = str(fonts), str(fonts / f["measure_file"])
        p["weights"] = {"mute": f["normal"], "base": f["normal"], "soft": f["normal"], "strong": f["strong"],
                        "emphasis": f["key"], "payoff": f["peak"]}
    else:
        p["weights"]["strong"] = "Montserrat-Bold"  # this file is only found by its PostScript name
    check_fonts(p["fonts_dir"], sorted(set(p["weights"].values())), folder / "10_WORK")
    save(folder / "10_WORK/caption_style.json", p)
    os.environ["VIBE_PROPER_WORDS"] = json.dumps(CAPITALS + c["keep_as_written"])


def bare(t):
    return re.sub(r"[^\w#'-]", "", t.lower().replace("’", "'"))


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest() if Path(path).exists() else ""


def ingredients(folder, manifest, work, settings):
    """Everything the finished file depends on. render writes it down and check compares it."""
    caption_style(settings, folder)
    return {"the cut": cut_file(folder, manifest).name, "captions.json": digest(work / "captions.json"),
            "the caption timing": digest(work / "clip_words.json"), "the caption styling": digest(work / "director.json"),
            "the caption settings": digest(work / "caption_style.json"),
            "the sound settings": [settings["music"], settings["voice_lufs"]],
            "the framing": [manifest["stages"].get("reframe"), manifest["stages"]["grade"]]}


def cmd_captions(a):
    folder, manifest, work = project(a.folder)
    settings = find_settings(folder)
    cut = cut_file(folder, manifest)
    heard = load(work / "cut_words.json")
    if not cut.exists() or heard["cut"] != cut.name:
        sys.exit("The cut changed since the words were written down. Run cut again.")
    plan_file = work / "captions.json"
    plan = load(plan_file) if plan_file.exists() else {}
    fixes, used = plan.get("fix", {}), set()
    words = []
    for i, w in enumerate(heard["words"]):
        fix = fixes.get(str(i))
        now = [w["word"]]
        if fix:
            used.add(str(i))
            if bare(fix["was"]) != bare(w["word"]):
                sys.exit(f"captions.json fixes word {i} as \"{fix['was']}\", but that word is now \"{w['word']}\". "
                         "The cut changed, so check every fix.")
            now = fix["now"]
        for j, t in enumerate(now):
            if t.startswith("-") and words:  # Whisper splits hyphenated words
                words[-1]["word"] += t
                words[-1]["end"] = w["end"]
            else:
                words.append({"word": t, "start": w["start"] + (w["end"] - w["start"]) * j / len(now), "end": w["end"]})
    if set(fixes) - used:
        sys.exit(f"captions.json fixes words that don't exist: {', '.join(sorted(set(fixes) - used))}")
    if not words:
        sys.exit("There are no words in this cut.")

    # Whisper often starts the first word after a pause inside the pause, or before it. Move it to where the voice comes back.
    length = probe(cut)["seconds"]
    quiet = a.quiet if a.quiet is not None else speech_level(audio(cut)) - 14
    r = subprocess.run(["ffmpeg", "-hide_banner", "-i", str(cut), "-vn", "-af", f"silencedetect=n={quiet}dB:d=0.12", "-f", "null", "-"],
                       capture_output=True, text=True).stderr
    gaps = list(zip(map(float, re.findall(r"silence_start: (-?[\d.]+)", r)), map(float, re.findall(r"silence_end: ([\d.]+)", r))))
    moved = 0
    for i, w in enumerate(words):
        # A word that starts a sentence is more likely to belong after the pause.
        slack = 0.25 if i and words[i - 1]["word"].endswith((".", "?", "!")) else 0.15
        for g0, g1 in gaps:
            # In the pause, or so little before it that the word can't have been said yet.
            before, after = g0 - w["start"], w["end"] - g1
            if g0 - 0.02 <= w["start"] < g1 or (0 < before <= 0.35 and after > -0.1 and before < max(after, 0) + slack):
                moved += g1 - w["start"] > 0.04
                w["start"] = g1
        w["end"] = min(max(w["end"], w["start"] + 0.08), length - 0.02)
    for x, y in zip(words, words[1:]):
        y["start"] = max(y["start"], x["start"] + 0.06)
        x["end"] = min(x["end"], y["start"])
    for w in words:
        w["start"], w["end"] = round(w["start"], 3), round(w["end"], 3)
    save(work / "clip_words.json", {"words": words})

    # The kit rewrites numbers and capitals, and the styling must be tied to its version of the words.
    caption_style(settings, folder)
    normal = work / "gen0/spice_norm.json"
    normal.unlink(missing_ok=True)
    (work / "captions_from.json").unlink(missing_ok=True)
    g = subprocess.run([sys.executable, str(SKILLS / "caption-clips/scripts/spice_caption.py"), str(cut), "--gen-only",
                        "--work", str(work / "gen0"), "--words", str(work / "clip_words.json")], capture_output=True, text=True)
    if not normal.exists():
        sys.exit((g.stderr or g.stdout)[-1500:])
    shown = [w["word"] for w in load(normal)["words"]]
    plain, style, missing, pos = [bare(t) for t in shown], {}, [], 0
    for phrase, level in plan.get("emphasis", []):
        if level not in LEVELS:
            sys.exit(f"Unknown emphasis \"{level}\". Use {', '.join(LEVELS)}.")
        want = [bare(t) for t in phrase.split()]
        at = next((i for i in range(pos, len(plain)) if plain[i:i + len(want)] == want), None)
        if at is None:
            missing.append(phrase); continue
        for i in range(at, at + len(want)):
            style[str(i)] = dict(LEVELS[level])
        pos = at + len(want)
    same = len(shown) == len(words)
    if same:  # end a caption where the sentence or clause ends
        for i, w in enumerate(words):
            if w["word"][-1:] in ".,?!":
                style.setdefault(str(i), {})["brk"] = True
    for first, last in plan.get("second_speaker", []):
        for i in range(first, last + 1):
            style.setdefault(str(i), {})["c"] = "guest"
    save(work / "director.json", {"words_sha256": hashlib.sha256(normal.read_bytes()).hexdigest(), "words": style, "voice_spans": []})
    save(work / "captions_from.json", {"cut": cut.name, "plan": digest(plan_file)})
    print(f"{moved} words moved to the end of the pause before them ({len(gaps)} pauses, quiet below {quiet:.0f} dB).")
    print("Each line starts with the number of its first caption word. *word* stands out.")
    line = []
    for i, t in enumerate(shown):
        line.append("*" + t + "*" if "w" in style.get(str(i), {}) else t)
        if style.get(str(i), {}).get("brk") or i == len(shown) - 1:
            print(f"{i - len(line) + 1:4d}  {' '.join(line)}")
            line = []
    if not same:
        print(f"NOTE: the kit joined or split words ({len(words)} became {len(shown)}), so captions don't break at punctuation.")
    if missing:
        (work / "captions_from.json").unlink()
        sys.exit("NOT FOUND, in this order: " + ", ".join(missing))


def cmd_render(a):
    folder, manifest, work = project(a.folder)
    settings = find_settings(folder)
    if not (work / "captions_from.json").exists():
        sys.exit("No finished captions. Run captions first, and fix what it reports.")
    made = load(work / "captions_from.json")
    if made["cut"] != cut_file(folder, manifest).name:
        sys.exit("The cut changed since the captions were made. Run cut and captions again.")
    if made["plan"] != digest(work / "captions.json"):
        sys.exit("captions.json changed since the captions were made. Run captions again.")
    caption_style(settings, folder)
    manifest["stages"]["captions"]["preset"] = str(work / "caption_style.json")
    manifest["stages"]["mix"].update(music=settings["music"], voice_lufs=settings["voice_lufs"])
    bump = []
    if a.new_version and list(folder.glob("20_DELIVER/v*/*.mp4")):
        manifest["output"]["name"] = re.sub(r"_V(\d+)\.mp4$", lambda m: f"_V{int(m[1]) + 1}.mp4", manifest["output"]["name"])
        bump = ["--bump"]
    save(folder / "manifest.json", manifest)
    with open(work / "render.log", "w") as log:
        code = subprocess.run([sys.executable, str(SKILLS / "render/engine.py"), str(folder), *bump], stdout=log, stderr=subprocess.STDOUT).returncode
    text = (work / "render.log").read_text()
    done = re.search(r"DELIVER → (.+)", text)
    if code or not done:
        sys.exit(f"The render failed. Log: {work / 'render.log'}\n{text[-1800:]}")
    picture = re.search(r"\] grade .*?key=(\w+)", text)[1]  # the finished picture, before the captions go on
    save(work / "rendered.json", {"file": str(Path(done[1]).relative_to(folder)), "sha256": digest(done[1]), "picture": picture,
                                  "from": ingredients(folder, manifest, work, settings)})
    print(done[1])


def finished(folder, manifest, work, settings):
    """The finished file, only if it was made from the cut, captions and settings that are there now."""
    if not (work / "rendered.json").exists():
        sys.exit("FAIL: nothing rendered yet, or it was made before check could tell what it was made from. Run render.")
    made = load(work / "rendered.json")
    mp4 = folder / made["file"]
    if digest(mp4) != made["sha256"]:
        sys.exit(f"FAIL: {mp4} is missing or isn't the file that render made. Run render.")
    now = ingredients(folder, manifest, work, settings)
    changed = [k for k in now if now[k] != made["from"].get(k)]
    if changed:
        sys.exit(f"FAIL: the finished file is out of date. Changed since the render: {', '.join(changed)}. "
                 "Run cut if the cut changed, then captions, render and check.")
    return mp4, folder / f"10_WORK/stages/grade/{made['picture']}.mp4"


def joins(folder, manifest, picture):
    """How far the finished picture jumps at each cut."""
    meta = load(cut_file(folder, manifest).with_suffix(".meta.json"))["meta"]
    found = []
    for s in meta["segments"][:-1]:
        fps, t = meta["fps"], s["out_frame"] / meta["fps"]
        around, near = round(0.3 * fps), round(0.1 * fps)
        x = frames(picture, t - around / fps, 2 * around)
        if len(x) == 2 * around:
            # The biggest jump near the cut, so that a second cut right after it counts too.
            found.append((t, max([difference(x[around - near], x[around + near])] + [difference(x[i], x[i + 1]) for i in range(len(x) - 1)])))
    return found


def cmd_check(a):
    folder, manifest, work = project(a.folder)
    settings = find_settings(folder)
    mp4, picture = finished(folder, manifest, work, settings)
    i, fails = probe(mp4), []
    r = subprocess.run([sys.executable, str(SKILLS / "edit/scripts/reqc.py"), str(mp4), "--project", str(folder)], capture_output=True, text=True)
    report = [l.strip() for l in r.stdout.splitlines() if "✗" in l]
    if r.returncode and not report:
        fails.append("the kit's checker did not run: " + r.stderr[-400:])
    fails += [l.lstrip("✗ ") for l in report]
    loud = subprocess.run(["ffmpeg", "-hide_banner", "-i", str(mp4), "-af", "ebur128=peak=true", "-f", "null", "-"],
                          capture_output=True, text=True).stderr.rsplit("Summary:", 1)[-1]
    lufs, peak = float(re.search(r"I:\s+(-?[\d.]+)", loud)[1]), float(re.search(r"Peak:\s+(-?[\d.]+)", loud)[1])
    if peak > -1:
        fails.append(f"peak {peak} dBFS is too hot, the limit is -1")
    if i["seconds"] > settings["max_seconds"]:
        fails.append(f"{i['seconds']:.0f}s is longer than max_seconds ({settings['max_seconds']})")
    if (i["width"], i["height"]) != (1080, 1920):
        fails.append(f"the size is {i['width']}x{i['height']}")
    # A frame is held at some joins, so the average is a little under the target.
    if i["hdr"] or abs(i["fps"] - i["nominal"]) > 1:
        fails.append(f"the file has HDR color or an uneven frame rate ({i['fps']:.2f} of {i['nominal']:.2f})")

    said = hear(audio(mp4), settings["language"], True)["text"].strip()
    shown = [w["word"] for w in load(work / "gen0/spice_norm.json")["words"]]
    # One picture a second, whole frame, to read every caption and check the framing.
    sheet = work / "check_frames.png"
    run("ffmpeg", "-y", "-v", "error", "-i", mp4, "-vf", f"fps=1,scale=216:-2,tile=10x{int(i['seconds']) // 10 + 1}", "-frames:v", "1", sheet)
    # The frames just before and after each cut, side by side.
    t, marks = 0.0, []
    segs = cut_segments(folder)
    for s in segs[:-1]:
        t += s["out"] - s["in"]
        marks += [max(0, t - 0.1), t + 0.1]
    if marks:
        pick = "+".join(f"eq(n,{round(m * i['fps'])})" for m in marks)
        run("ffmpeg", "-y", "-v", "error", "-i", mp4, "-vf", f"select='{pick}',scale=216:-2,tile=8x{(len(marks) + 7) // 8}",
            "-fps_mode", "vfr", "-frames:v", "1", work / "check_cuts.png")
    print(f"{mp4}\n{i['seconds']:.1f}s  {i['width']}x{i['height']}  {i['fps']:.2f} fps  {lufs} LUFS  peak {peak} dBFS\n")
    jumps = joins(folder, manifest, picture)
    if jumps:
        print("Jump at each cut: " + ", ".join(f"{t:.1f}s {d:.0f}" + (" LOOK" if 14 < d <= 40 else " (other shot)" if d > 40 else "")
                                              for t, d in jumps) + "\n")
    print("HEARD, hesitations included:\n" + said + "\n\nCAPTIONS:\n" + " ".join(shown) + "\n")
    print(f"Look at: {sheet}" + (f"\n         {work / 'check_cuts.png'} (pairs: before and after each cut)" if marks else ""))
    print("\n" + ("FAIL\n- " + "\n- ".join(fails) if fails else "PASS, as far as a script can tell." +
                  (" Watch the cuts marked LOOK before you hand it over." if any(14 < d <= 40 for _, d in jumps) else "")))
    return 1 if fails else 0


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="command", required=True, metavar="COMMAND")

    def add(name, fn, text):
        c = sub.add_parser(name, help=text, description=text)
        c.set_defaults(fn=fn)
        return c

    c = add("inspect", cmd_inspect, "Say what a recording is, and whether it needs prepare")
    c.add_argument("files", nargs="+")
    c = add("prepare", cmd_prepare, "Make a working copy with normal color and a steady frame rate, and a .wav beside it")
    c.add_argument("file"); c.add_argument("out", help="a new .mov file"); c.add_argument("--fps", type=int, default=30)
    c = add("transcribe", cmd_transcribe, "Write down the words of a recording, with times")
    c.add_argument("file"); c.add_argument("out", help="a .json file; a readable .txt goes beside it")
    c.add_argument("--start", type=float); c.add_argument("--end", type=float); c.add_argument("--language", default="en")
    c.add_argument("--hesitations", action="store_true", help="also write down um and uh")
    c = add("new", cmd_new, "Start a short")
    c.add_argument("folder"); c.add_argument("--title", required=True); c.add_argument("--video", required=True)
    c.add_argument("--audio", help="if the sound is in another file that starts at the same moment"); c.add_argument("--settings")
    c = add("levels", cmd_levels, "Loudness every 0.05 s, to find where a word really starts or ends")
    c.add_argument("file"); c.add_argument("start", type=float); c.add_argument("end", type=float)
    c = add("listen", cmd_listen, "Join pieces of a recording and write down what is heard, to test a cut before making it")
    c.add_argument("file"); c.add_argument("pieces", nargs="+", metavar="START-END"); c.add_argument("--language", default="en")
    c = add("seams", cmd_seams, "Show how much the picture jumps at each cut, and a better place in the same pause")
    c.add_argument("folder"); c.add_argument("--apply", action="store_true", help="move the cuts that are over --good")
    c.add_argument("--good", type=float, default=8); c.add_argument("--max-pause", type=float, default=0.5)
    c.add_argument("--quiet", type=float, default=-37, help="dB below which nobody is speaking")
    c = add("cut", cmd_cut, "Make the cut from cuts.json and number its words")
    c.add_argument("folder")
    c = add("captions", cmd_captions, "Time and style the captions from captions.json")
    c.add_argument("folder"); c.add_argument("--quiet", type=float, help="dB below which nobody is speaking (default: 14 dB under the voice)")
    c = add("render", cmd_render, "Make the finished file")
    c.add_argument("folder"); c.add_argument("--new-version", action="store_true", help="keep the old file and make the next version")
    c = add("check", cmd_check, "Check the finished file and make the pictures to look at")
    c.add_argument("folder")
    a = p.parse_args()
    return a.fn(a)


if __name__ == "__main__":
    sys.exit(main())
