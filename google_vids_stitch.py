"""Remove verified repeated footage from ordered Google Vids extensions."""
import argparse
import json
import math
from pathlib import Path
from statistics import mean
import subprocess
import tempfile

FPS = 24
PIXELS = 24 * 32


def run(*args):
    return subprocess.check_output(args)


def media(path):
    probe = json.loads(run("ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", str(path)))
    video = next(stream for stream in probe["streams"] if stream["codec_type"] == "video")
    return float(probe["format"]["duration"]), video["width"], video["height"], any(
        stream["codec_type"] == "audio" for stream in probe["streams"]
    )


def frames(path, start, duration):
    raw = run("ffmpeg", "-v", "error", "-ss", str(start), "-i", str(path), "-t", str(duration),
              "-an", "-vf", f"fps={FPS},scale=24:32,format=gray", "-f", "rawvideo", "-")
    return [raw[i:i + PIXELS] for i in range(0, len(raw), PIXELS)]


def distance(a, b):
    return mean(abs(x - y) for x, y in zip(a, b))


def overlap(previous, current, previous_duration, current_duration):
    tail = frames(previous, max(0, previous_duration - 11), 11)
    head = frames(current, 0, min(current_duration, 11))
    candidates = []
    for count in range(FPS, min(len(tail), len(head) - 1, int(current_duration * FPS) - FPS // 2, 10 * FPS) + 1):
        # Compare a spread of frames across the entire candidate overlap.
        offsets = [round((count - 1) * i / 11) for i in range(12)]
        # A stationary pose can look identical at several unrelated times.
        # Require recognizable motion within both sides of the candidate.
        landmarks = offsets[1:-1:2]
        prior_motion = max(distance(tail[-count + i], tail[-count + j])
                           for i in landmarks for j in landmarks if i < j)
        next_motion = max(distance(head[i], head[j])
                          for i in landmarks for j in landmarks if i < j)
        if min(prior_motion, next_motion) < 2:
            continue
        errors = [distance(tail[-count + i], head[i]) for i in offsets]
        # Timeline exports can blend a boundary frame. Only discount the
        # worst endpoint, keeping every interior sample in the evidence.
        endpoint = min(errors[0], errors[-1])
        interior = [endpoint, *errors[1:-1]]
        candidates.append((mean(interior), max(interior), count))
    if not candidates:
        raise ValueError("not enough footage to verify an overlap")
    score, worst, count = min(candidates)
    rival = min((s for s, _, n in candidates if abs(n - count) > FPS // 3), default=255)
    if score > 4 or worst > 9 or rival - score < .4:
        raise ValueError("overlap is unclear. Add the verified trim seconds after | on this clip's line, or enter | 0 for an intentional cut")
    return count / FPS


def extend_overlap(previous, current, previous_duration):
    prior = frames(previous, 0, previous_duration)
    head = frames(current, 0, 11)
    samples = range(FPS // 4, 8 * FPS, FPS // 2)
    candidates = [
        (mean(distance(prior[offset + i], head[i]) for i in samples), offset)
        for offset in range(max(0, len(prior) - 9 * FPS) + 1)
    ]
    if not candidates or len(head) < 10 * FPS:
        raise ValueError("Extend source footage could not be measured")
    score, offset = min(candidates)
    if score > 3:
        raise ValueError("Extend prefix does not match the preceding generated clip")
    expected_tail = max(0, len(prior) - 10 * FPS)
    if abs(offset - expected_tail) > FPS // 2:
        raise ValueError("Extend reused an earlier part of the preceding clip. Trimming alone cannot restore continuity.")
    start = 9 * FPS
    end = min(len(head), len(prior) - offset, round(10.4 * FPS))
    for i in range(start, end - 3):
        if all(distance(prior[offset + j], head[j]) > max(4, 3 * score) for j in range(i, i + 4)):
            return i / FPS
    if end <= round(10.1 * FPS):
        return end / FPS
    raise ValueError("Could not verify where the Extend source footage ends")


def stitch(entries, output, *, canvas=None):
    if output.exists():
        raise ValueError("Choose a new output filename.")
    paths = [entry[0] for entry in entries]
    info = [media(path) for path in paths]
    _, width, height, _ = info[0]
    if canvas and any(w * canvas[1] != h * canvas[0] for _, w, h, _ in info):
        raise ValueError("Verified scene media does not match the project aspect ratio.")
    if canvas:
        width, height = canvas
    width, height = width // 2 * 2, height // 2 * 2
    trims = [0]
    for index in range(1, len(entries)):
        trim = entries[index][1]
        if trim is None:
            try:
                trim = overlap(paths[index - 1], paths[index], info[index - 1][0], info[index][0])
            except ValueError as error:
                raise ValueError(f"Join {index} -> {index + 1}: {error}") from error
        if not math.isfinite(trim) or not 0 <= trim < info[index][0]:
            raise ValueError(f"Clip {index + 1}: trim must be smaller than the clip duration.")
        trims.append(trim)
        print(f"Join {index} -> {index + 1}: remove {trim:.3f}s from {paths[index].name}", flush=True)
    with tempfile.TemporaryDirectory(prefix="vids-stitch-", dir=output.parent) as directory:
        folder = Path(directory)
        names = []
        for index, (source, trim, (duration, _, _, has_audio)) in enumerate(zip(paths, trims, info)):
            name = f"part-{index:04}.mp4"
            target = folder / name
            args = ["ffmpeg", "-v", "error", "-ss", str(trim), "-i", str(source)]
            if not has_audio:
                args += ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]
            args += ["-map", "0:v:0", "-map", "0:a:0" if has_audio else "1:a:0",
                     "-vf", f"fps={FPS},scale={width}:{height}:force_original_aspect_ratio=decrease,"
                            f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1",
                     "-af", "apad", "-t", str(duration - trim), "-c:v", "libx264",
                     "-preset", "fast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000",
                     "-ac", "2", str(target)]
            subprocess.run(args, check=True)
            names.append(name)
        manifest = folder / "parts.txt"
        manifest.write_text("".join(f"file {name}\n" for name in names), encoding="utf-8")
        final = folder / "assembled.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "concat", "-safe", "1", "-i", str(manifest),
                        "-c", "copy", "-movflags", "+faststart", str(final)], check=True)
        actual, _, _, audio = media(final)
        expected = sum(row[0] - trim for row, trim in zip(info, trims))
        if not audio or abs(actual - expected) > max(.15, len(paths) / FPS * 2):
            raise ValueError(f"Output verification failed: expected {expected:.2f}s, got {actual:.2f}s.")
        # A hard link publishes the verified file without overwriting an existing export.
        output.hardlink_to(final)
    print(f"Exported {actual:.2f}s: {output}", flush=True)


def timeline_time(value):
    parts = value.strip().split(":")
    return sum(float(part) * 60 ** index for index, part in enumerate(reversed(parts)))


def append_thumbnail(source, thumbnail, output):
    duration, width, height, audio = media(source)
    width, height = width // 2 * 2, height // 2 * 2
    with tempfile.TemporaryDirectory(prefix="vids-end-card-", dir=output.parent) as directory:
        rendered = Path(directory) / "final.mp4"
        filters = (
            f"[0:v]setsar=1,fps={FPS},format=yuv420p[main];"
            f"[1:v]scale={width}:{height}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
            f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={FPS},format=yuv420p[end];"
            "[main][end]concat=n=2:v=1:a=0[video]"
        )
        command = ["ffmpeg", "-v", "error", "-i", str(source), "-loop", "1", "-framerate", str(FPS),
                   "-t", "1", "-i", str(thumbnail), "-filter_complex", filters, "-map", "[video]"]
        if audio:
            command += ["-map", "0:a:0", "-af", "apad", "-c:a", "aac"]
        subprocess.run(command + ["-t", str(duration + 1), "-c:v", "libx264", "-preset", "fast",
                                  "-movflags", "+faststart", str(rendered)], check=True)
        actual, _, _, final_audio = media(rendered)
        if abs(actual - duration - 1) > .15 or final_audio != audio:
            raise ValueError("Thumbnail end card verification failed.")
        output.hardlink_to(rendered)
    print(f"Attached 1-second thumbnail end card: {output}", flush=True)


def apply_micro_drama_score(source, output):
    from video_editing import ROOT, mix_custom_bgm, resolve_custom_bgm, settings

    cfg = settings()
    if not cfg["custom_bgm_enabled"]:
        output.hardlink_to(source)
        return
    duration, width, height, audio = media(source)
    music = resolve_custom_bgm(cfg, "reference-micro-drama", ROOT)
    with tempfile.TemporaryDirectory(prefix="vids-score-", dir=output.parent) as directory:
        folder = Path(directory)
        if music is None:
            music = folder / "suspense-bed.wav"
            # A continuous low drone, a mounting pulse, then a warmer resolution.
            turn = duration * .78
            pulse = f"sin(2*PI*74*t)*(0.5+0.5*sin(2*PI*1.35*t))*(0.12+0.32*t/{duration})"
            tension = f"0.13*sin(2*PI*55*t)+({pulse})"
            relief = "0.13*sin(2*PI*55*t)+0.12*sin(2*PI*110*t)+0.08*sin(2*PI*165*t)"
            blend = f"clip((t-{turn})/1.5,0,1)"
            cue = f"min(1,t/0.8)*(({tension})*(1-{blend})+({relief})*{blend})"
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i",
                            f"aevalsrc='{cue}':s=48000:d={duration}", str(music)], check=True)
        rendered = folder / "mixed.mp4"
        mix_custom_bgm(source, rendered, music, cfg, duration, duration, audio)
        actual, out_width, out_height, final_audio = media(rendered)
        if abs(actual - duration) > .15 or (out_width, out_height) != (width, height) or not final_audio:
            raise ValueError("Micro Drama score verification failed.")
        output.hardlink_to(rendered)


def stitch_timeline(source, marks, output, extend_prefix=None):
    duration, _, _, has_audio = media(source)
    boundaries = [0, *(timeline_time(value) for value in marks.split(",")), duration]
    if any(not math.isfinite(value) for value in boundaries) or any(
        end <= start for start, end in zip(boundaries, boundaries[1:])
    ):
        raise ValueError("Enter ascending scene start times, excluding zero and the end of the timeline.")
    with tempfile.TemporaryDirectory(prefix="vids-timeline-", dir=output.parent) as directory:
        entries = []
        for index, (start, end) in enumerate(zip(boundaries, boundaries[1:])):
            clip = Path(directory) / f"scene-{index + 1:03}.mp4"
            args = ["ffmpeg", "-v", "error", "-ss", str(start), "-i", str(source),
                    "-t", str(end - start), "-map", "0:v:0", "-c:v", "libx264", "-preset", "fast"]
            if has_audio:
                args += ["-map", "0:a:0", "-c:a", "aac"]
            subprocess.run([*args, str(clip)], check=True)
            trim = None
            if extend_prefix is not None and index:
                length = end - start
                if abs(length - 10) <= .5:
                    trim = 0
                elif abs(length - (10 + extend_prefix)) <= .5:
                    previous = entries[-1][0]
                    try:
                        trim = extend_overlap(previous, clip, start - boundaries[index - 1])
                    except ValueError as error:
                        raise ValueError(f"Scene {index + 1}: {error}") from error
                else:
                    raise ValueError(f"Scene {index + 1} has an unexpected Extend duration of {length:.2f}s.")
            entries.append((clip, trim))
        stitch(entries, output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("entries", nargs="+")
    parser.add_argument("--scene-starts", help="Comma-separated scene starts after scene 1")
    parser.add_argument("--thumbnail-end-card", type=Path, help="Append this still to one finished MP4")
    parser.add_argument("--extend-prefix", type=float, choices=[10.0],
                        help="Remove the Google Vids 10-second source segment from standard Extend exports")
    parser.add_argument("--micro-drama-score", action="store_true")
    parser.add_argument("--verified-timeline-media", choices=["9:16", "16:9"])
    args = parser.parse_args()
    entries = []
    for entry in args.entries:
        path, separator, trim = entry.partition("|")
        entries.append((Path(path.strip().strip('"')).resolve(), float(trim) if separator else None))
    if not args.scene_starts and not args.thumbnail_end_card and not args.micro_drama_score and not args.verified_timeline_media and len(entries) < 2:
        parser.error("Select at least two clips in playback order.")
    try:
        if args.verified_timeline_media:
            canvas = (1080, 1920) if args.verified_timeline_media == "9:16" else (1920, 1080)
            ordered = []
            for index, (source, seconds) in enumerate(entries):
                duration, _, _, _ = media(source)
                expected = 10 if index else 15
                if seconds is None or abs(seconds - expected) > .1 or duration < seconds - .12:
                    raise ValueError(f"Scene {index + 1} does not match the verified timeline duration.")
                trim = max(0, duration - seconds) if index else 0
                if (index and min(abs(trim), abs(trim - 10)) > .5) or (not index and abs(duration - seconds) > .12):
                    raise ValueError(f"Scene {index + 1} does not match the verified source trim.")
                ordered.append((source, trim))
            stitch(ordered, args.output.resolve(), canvas=canvas)
        elif args.micro_drama_score:
            if args.scene_starts or args.thumbnail_end_card or len(entries) != 1 or entries[0][1] is not None:
                raise ValueError("Micro Drama scoring takes one finished MP4.")
            apply_micro_drama_score(entries[0][0], args.output.resolve())
        elif args.thumbnail_end_card:
            if args.scene_starts or len(entries) != 1 or entries[0][1] is not None:
                raise ValueError("Thumbnail end card takes one finished MP4.")
            append_thumbnail(entries[0][0], args.thumbnail_end_card.resolve(), args.output.resolve())
        elif args.scene_starts:
            if len(entries) != 1 or entries[0][1] is not None:
                raise ValueError("Single timeline mode takes one MP4.")
            stitch_timeline(entries[0][0], args.scene_starts, args.output.resolve(), args.extend_prefix)
        else:
            stitch(entries, args.output.resolve())
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        parser.exit(2, f"RECOVERY_REVIEW_REQUIRED: {error}\n")
