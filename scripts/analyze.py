"""Produce local audio evidence for a file, NetEase song, or public link."""

import argparse
import importlib.metadata
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from statistics import pstdev
from struct import pack, unpack

from netease import acquire_netease, is_netease_url
from web_source import acquire_public

MAX_WINDOW = 300
MIN_WINDOW = 2
DEMUXERS = "aac,aiff,amr,asf,avi,flac,matroska,webm,mov,mp3,mpegts,ogg,wav,wv"
# Frequency bands used by the pinned evidence engine, in band_mix order.
BAND_MIX_HZ = [[30, 120], [120, 300], [300, 800], [800, 2000], [2000, 5000], [5000, 12000]]


class JsonArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        print(json.dumps({"ok": False, "error": message}, ensure_ascii=True))
        self.exit(2)


class RecordingChoiceRequired(RuntimeError):
    def __init__(self, candidates):
        super().__init__("找到多个同名录音，请按歌手或版本确认其中一首。")
        self.candidates = candidates


def time_argument(value):
    if not re.fullmatch(r"(?:\d+:){0,2}\d+(?:\.\d+)?", value):
        raise argparse.ArgumentTypeError("时间应为秒数或 MM:SS。")
    seconds = 0.0
    fields = value.split(":")
    if any(float(field) >= 60 for field in fields[1:]):
        raise argparse.ArgumentTypeError("冒号后的分或秒必须小于 60。")
    for field in fields:
        seconds = seconds * 60 + float(field)
    if not math.isfinite(seconds) or seconds > 24 * 3600:
        raise argparse.ArgumentTypeError("时间需在 24 小时内。")
    return round(seconds, 6)


def _ffmpeg():
    executable = shutil.which("ffmpeg")
    if executable:
        return executable
    try:
        from imageio_ffmpeg import get_ffmpeg_exe
        return get_ffmpeg_exe()
    except (ImportError, RuntimeError):
        raise RuntimeError("找不到 FFmpeg。请安装系统 FFmpeg 或技能依赖。") from None


def _run(command, *, timeout, cwd, purpose):
    env = os.environ.copy()
    env.update(PYTHONUTF8="1", OMP_NUM_THREADS="2", OPENBLAS_NUM_THREADS="2", MKL_NUM_THREADS="2")
    try:
        result = subprocess.run(command, capture_output=True, cwd=cwd, env=env, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"{purpose}超时。请缩短选段后重试。") from None
    return result


def _trim_pcm_float_wave(path, frames, covered_frames):
    """Trim a supported FFmpeg scratch WAV without copying its PCM."""
    frame_bytes = 8  # two float32 channels
    with path.open("r+b") as stream:
        header = stream.read(12)
        if len(header) != 12:
            return False
        riff, size, wave = unpack("<4sI4s", header)
        end = stream.seek(0, 2)
        if riff != b"RIFF" or wave != b"WAVE" or end != size + 8:
            return False
        stream.seek(12)
        format_checked = False
        fact_offset = None
        for _ in range(16):
            chunk_offset = stream.tell()
            header = stream.read(8)
            if len(header) != 8:
                return False
            name, length = unpack("<4sI", header)
            data_offset = stream.tell()
            next_chunk = data_offset + length + length % 2
            if next_chunk > end:
                return False
            if name == b"fmt ":
                if format_checked or length not in (16, 18):
                    return False
                format_data = stream.read(length)
                expected = (3, 2, 22050, 22050 * frame_bytes, frame_bytes, 32)
                if len(format_data) != length or unpack("<HHIIHH", format_data[:16]) != expected:
                    return False
                format_checked = True
            elif name == b"fact":
                sample_count = stream.read(4) if length == 4 else b""
                if fact_offset is not None or len(sample_count) != 4 or unpack("<I", sample_count)[0] != frames:
                    return False
                fact_offset = data_offset
            elif name == b"data":
                if (not format_checked or fact_offset is None or next_chunk != end
                        or length != frames * frame_bytes or not 0 < covered_frames < frames):
                    return False
                kept = covered_frames * frame_bytes
                expected_end = data_offset + kept
                for position, value in ((4, expected_end - 8), (fact_offset, covered_frames), (chunk_offset + 4, kept)):
                    stream.seek(position)
                    if stream.write(pack("<I", value)) != 4:
                        raise OSError("short scratch WAV header write")
                stream.flush()
                if stream.truncate(expected_end) != expected_end:
                    raise OSError("scratch WAV could not be truncated")
                return True
            stream.seek(next_chunk)
    return False


def _normalize(source, directory, start, explicit_end):
    from soundfile import SoundFile, SoundFileError

    audio = directory / "analysis.wav"
    window = min(MAX_WINDOW, round(explicit_end - start, 6)) if explicit_end is not None else MAX_WINDOW
    # Decode slightly beyond the report window to detect an automatic cutoff.
    result = _run([_ffmpeg(), "-nostdin", "-hide_banner", "-loglevel", "error", "-threads", "2",
                   "-protocol_whitelist", "file,pipe", "-format_whitelist", DEMUXERS,
                   "-ss", str(start), "-i", str(source), "-map", "0:a:0", "-t", str(window + 0.5),
                   "-map_metadata", "-1", "-ar", "22050", "-ac", "2", "-c:a", "pcm_f32le", str(audio)],
                  timeout=120, cwd=directory, purpose="音频解码")
    if result.returncode or not audio.is_file():
        raise RuntimeError("无法解码音频。请使用未加密的 MP3、FLAC、WAV、M4A、OGG 或有音轨的常见视频文件。")
    try:
        with SoundFile(audio) as data:
            frames, samplerate, channels = data.frames, data.samplerate, data.channels
        decoded = frames / samplerate
        covered_frames = min(frames, round(window * samplerate))
        covered = covered_frames / samplerate
        if covered < MIN_WINDOW:
            raise ValueError("选段可解码音频不足 2 秒，请调整时间范围。")
        if covered_frames < frames:
            trimmed = directory / "analysis-window.wav"
            if _trim_pcm_float_wave(audio, frames, covered_frames):
                # The scratch file is consumed by a different process. Verify its new header before publishing the path.
                with SoundFile(audio) as data:
                    if (data.frames, data.samplerate, data.channels) != (covered_frames, samplerate, channels):
                        raise RuntimeError("无法读取解码后的音频。")
                audio.rename(trimmed)
            else:
                with SoundFile(audio) as data, SoundFile(trimmed, mode="w", samplerate=samplerate, channels=channels, subtype="FLOAT") as output:
                    for block in data.blocks(blocksize=65536, frames=covered_frames, dtype="float32"):
                        output.write(block)
            audio = trimmed
    except (SoundFileError, OSError):
        raise RuntimeError("无法读取解码后的音频。") from None
    scope = {"start_seconds": round(start, 3), "end_seconds": round(start + covered, 3),
             "duration_seconds": round(covered, 3), "requested_end_seconds": explicit_end,
             "audio_extends_past_window": decoded > window + 0.02,
             "window_limit_reached": window == MAX_WINDOW and decoded > window + 0.02,
             "requested_end_not_reached": explicit_end is not None and covered < explicit_end - start - 0.02,
             "evidence_times_relative_to_start": True}
    return audio, covered, scope


def _replace_nonfinite(value):
    if isinstance(value, dict):
        return {key: _replace_nonfinite(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_replace_nonfinite(item) for item in value]
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return value


def _bound_timeline(evidence, seconds):
    # Centered analysis frames and timestamp rounding can produce an empty
    # trailing bin in the upstream report. Do not interpret it as a section.
    end = round(seconds, 3)
    timeline = evidence["timeline"]
    for group, key in ((timeline, "energy"), (evidence["activity"], "timeline")):
        rows = group[key]
        for row in rows:
            row["end_sec"] = min(row["end_sec"], end)
        group[key] = [row for row in rows if row["start_sec"] < row["end_sec"]]
        if key == "energy" and len(group[key]) != len(rows):
            energy = [row["mean_dbfs"] for row in group[key] if row["mean_dbfs"] is not None]
            evidence["summary"]["energy_range_dbfs"] = (
                {"min": min(energy), "max": max(energy), "std": round(pstdev(energy), 2)} if energy else None
            )
    timeline["section_boundaries"] = [row for row in timeline["section_boundaries"] if 0 < row["time_sec"] < end]


def _analyze(audio, seconds, directory):
    command = [sys.executable, "-m", "music_evidence_engine", str(audio), "--json"]
    if seconds < 48:
        command.extend(["--blocks", str(round(max(2, seconds / 6), 2))])
    result = _run(command, timeout=240, cwd=directory, purpose="本地音乐分析")
    if not result.returncode:
        report = result.stdout.decode("utf-8", errors="replace").strip()
        try:
            evidence = json.loads(report)
        except ValueError:
            evidence = None
        if isinstance(evidence, dict) and "measurements" in evidence:
            return _replace_nonfinite(evidence)
    raise RuntimeError("音乐引擎无法为这段音频生成有效证据。可选取更长的有效音频重试。")


def _tag_source(source, path):
    from mutagen import File
    from mutagen import MutagenError

    try:
        tags = File(path, easy=True)
    except (MutagenError, OSError, ValueError):
        return
    if tags is None:
        return
    for name in ("title", "artist"):
        entries = tags.get(name)
        if not source.get(name) and entries and isinstance(entries[0], str):
            source[name] = entries[0].strip()[:300]


def _acquire_by_title(title, artist, directory):
    from netease_catalog import lookup_recordings

    matches = lookup_recordings(title, artist)
    if not matches:
        raise ValueError("网易云曲库没有找到匹配的录音。可换一个版本，或提供链接或音频。")
    if len(matches) > 1:
        raise RecordingChoiceRequired(matches)
    match = matches[0]
    path, source = acquire_netease(match["id"], directory)
    source.update(title=match["title"], artist=match["artist"])
    return path, source


def analyze(args):
    try:
        version = importlib.metadata.version("music-evidence-engine")
    except importlib.metadata.PackageNotFoundError:
        raise RuntimeError("缺少 Music Evidence Engine。请先安装技能的 requirements.txt。") from None
    with tempfile.TemporaryDirectory(prefix="openclaw-music-") as tmp:
        directory = Path(tmp)
        if args.file:
            input_path = Path(args.file).expanduser().resolve(strict=True)
            if not input_path.is_file():
                raise ValueError("音频附件必须是文件。")
            source = {"type": "file", "filename": input_path.name}
        elif args.title is not None:
            input_path, source = _acquire_by_title(args.title, args.artist, directory)
        elif args.netease or is_netease_url(args.url):
            input_path, source = acquire_netease(args.netease or args.url, directory)
        else:
            input_path, source = acquire_public(args.url, directory)
        audio, covered, scope = _normalize(input_path, directory, args.start, args.end)
        _tag_source(source, input_path)
        evidence = _analyze(audio, covered, directory)
        _bound_timeline(evidence, covered)
        evidence["activity"]["band_mix_hz"] = BAND_MIX_HZ
        # This inner scope describes a temporary normalized version. The outer
        # scope maps timestamps to the user's original recording.
        evidence.pop("scope", None)
        return {"ok": True, "engine": "music-evidence-engine", "engine_version": version,
                "source": source, "scope": scope, "evidence": evidence}


def main():
    parser = JsonArgumentParser(description=__doc__)
    inputs = parser.add_mutually_exclusive_group(required=True)
    inputs.add_argument("--file", help="path to a local attachment or audio file")
    inputs.add_argument("--url", help="NetEase or public music URL")
    inputs.add_argument("--netease", help="NetEase single-song URL or numeric song ID")
    inputs.add_argument("--title", help="look up a single recording by title in NetEase")
    parser.add_argument("--artist", help="match a credited artist when looking up --title")
    parser.add_argument("--start", type=time_argument, default=0.0)
    parser.add_argument("--end", type=time_argument)
    args = parser.parse_args()
    if args.end is not None and round(args.end - args.start, 6) < MIN_WINDOW:
        parser.error("结束时间至少应比开始时间晚 2 秒。")
    if args.artist is not None and args.title is None:
        parser.error("--artist 与 --title 一起使用。")
    try:
        output = analyze(args)
    except RecordingChoiceRequired as exc:
        output = {"ok": False, "error": str(exc), "candidates": exc.candidates}
    except (ValueError, RuntimeError) as exc:
        output = {"ok": False, "error": str(exc)}
    except ImportError:
        output = {"ok": False, "error": "缺少音频处理依赖。请先安装技能的 requirements.txt。"}
    except OSError:
        output = {"ok": False, "error": "音频文件不存在、无法读取，或临时目录不可用。"}
    print(json.dumps(output, ensure_ascii=True, allow_nan=False))
    return 0 if output["ok"] else 1


def _use_installed_environment():
    script = Path(__file__).resolve()
    environment = script.parents[1] / ".venv"
    interpreter = environment / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if interpreter.is_file() and Path(sys.prefix).resolve() != environment.resolve():
        os.execv(str(interpreter), [str(interpreter), str(script), *sys.argv[1:]])


if __name__ == "__main__":
    _use_installed_environment()
    raise SystemExit(main())
