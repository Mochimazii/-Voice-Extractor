"""Keep desktop audio operations in the installed Python worker."""
from __future__ import annotations

from array import array
from functools import lru_cache
import hashlib
import json
import logging
import math
import os
import tempfile
from pathlib import Path
import shutil
import subprocess
import sys
import wave

from extractor.recall import MIN_TARGET_SECONDS
from launcher.media_probe import probe_media_streams, resolve_ffprobe, win_cli_path

MIN_EDIT_SECONDS = 0.20


def validate_export_destination(destination: Path, batches, *, folder=False, work_root=None) -> None:
    target = Path(destination).resolve()
    work_root = work_root or os.environ.get("VOICE_EXTRACT_WORK_ROOT")

    def check_work(path):
        if target.is_relative_to(Path(path).resolve()):
            raise ValueError("导出目标不能位于程序 work 缓存目录，请另选输出路径")

    if work_root:
        check_work(work_root)
    for batch in batches:
        source = Path(batch).resolve()
        if not work_root and source.parent.name.casefold() == "output":
            check_work(source.parent.parent / "work")
        if target.is_relative_to(source) or source.is_relative_to(target):
            raise ValueError(f"导出目录不能与输入批次「{source.name}」相同或互相包含，请另选输出路径")
    if folder and target.exists() and (not target.is_dir() or next(target.iterdir(), None) is not None):
        raise ValueError("目标导出文件夹非空，请选择空目录或新目录以避免混入旧文件")


def _fast_pcm_write_sequence(source: Path, destination: Path, intervals: list) -> float | None:
    """Slice standard PCM WAV directly in-process in <2ms without spawning Python."""
    try:
        with wave.open(str(source), "rb") as src:
            if src.getcomptype() != "NONE":
                return None
            n_channels = src.getnchannels()
            sampwidth = src.getsampwidth()
            rate = src.getframerate()
            n_frames = src.getnframes()
            if rate <= 0 or n_channels <= 0 or sampwidth not in (1, 2, 3, 4):
                return None
            frame_bytes = n_channels * sampwidth
            gap_frames = max(0, round(0.15 * rate))
            silence_byte = b"\x80" if sampwidth == 1 else b"\x00"
            silence_chunk = silence_byte * (gap_frames * frame_bytes)
            chunks: list[bytes] = []
            total_frames = 0
            for idx, (a, b) in enumerate(intervals):
                f0 = max(0, min(n_frames, round(float(a) * rate)))
                f1 = max(f0, min(n_frames, round(float(b) * rate)))
                if f1 <= f0:
                    continue
                if chunks and silence_chunk:
                    chunks.append(silence_chunk)
                    total_frames += gap_frames
                src.setpos(f0)
                chunks.append(src.readframes(f1 - f0))
                total_frames += f1 - f0
        if total_frames <= 0:
            raise ValueError("没有可播放的保留段")
        with wave.open(str(destination), "wb") as dst:
            dst.setnchannels(n_channels)
            dst.setsampwidth(sampwidth)
            dst.setframerate(rate)
            for chunk in chunks:
                dst.writeframesraw(chunk)
        return total_frames / rate
    except (wave.Error, EOFError):
        return None


def _resolve_ffmpeg(ffmpeg_path: Path | str | None = None) -> Path:
    for value in (ffmpeg_path, os.environ.get("VOICE_EXTRACT_FFMPEG")):
        if value and (candidate := Path(value)).is_file():
            return candidate
    if getattr(sys, "frozen", False):
        from launcher.portable_resources import resolve_frozen_python

        candidate = Path(resolve_frozen_python()[2]["VOICE_EXTRACT_FFMPEG"])
        if candidate.is_file():
            return candidate

    from extractor.config import FFMPEG

    root = Path(__file__).resolve().parents[1]
    for candidate in (FFMPEG, root / "resource" / "tools" / "ffmpeg.exe", root / "tools" / "ffmpeg.exe"):
        if candidate.is_file():
            return candidate
    found = shutil.which("ffmpeg")
    if found and Path(found).is_file():
        return Path(found)
    return FFMPEG


def video_start_offset(source: Path, ffprobe_path=None) -> float:
    """Translate video-relative times to FFmpeg input seek times."""
    try:
        info = source.stat()
        return _video_offset(source.absolute(), resolve_ffprobe(ffprobe_path), info.st_mtime_ns, info.st_size)
    except (OSError, subprocess.SubprocessError, KeyError, TypeError, ValueError, OverflowError, AttributeError) as exc:
        logging.getLogger(__name__).debug("无法读取视频起始偏移，保持原时间轴：%s：%s", source, exc)
        return 0.0


@lru_cache(maxsize=128)
def _video_offset(source: Path, ffprobe: Path, mtime_ns: int, size: int) -> float:
    probe = subprocess.run(
        [str(ffprobe), "-v", "error", "-show_entries",
         "format=start_time:stream=codec_type,start_time:stream_disposition=attached_pic",
         "-of", "json", win_cli_path(source)],
        stdin=subprocess.DEVNULL, capture_output=True, check=True, timeout=15,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    data = json.loads(probe.stdout)
    video = next((s for s in data["streams"] if s.get("codec_type") == "video"
                  and not s.get("disposition", {}).get("attached_pic")), None)
    if video is None:
        return 0.0
    container = data.get("format") or {}
    rel = round(float(video["start_time"]) - float(container.get("start_time") or 0.0), 6)
    return rel if math.isfinite(rel) and rel > 0.05 else 0.0


def _pcm_wav_options(source, ffprobe=None, rate=None):
    # FFmpeg writes WAVE_FORMAT_EXTENSIBLE for surround or high-rate PCM.
    streams = probe_media_streams(Path(source), ffprobe_path=ffprobe)["audio"]
    track = streams[0] if streams else {}
    channels = min(2, track.get("channels") or 1)
    args = ["-c:a", "pcm_s16le", "-ac", str(channels)]
    if rate or not track.get("sample_rate") or track["sample_rate"] > 48000:
        args.extend(("-ar", str(rate or 48000)))
    return args


def _decode_pcm(source, destination, *, start=0.0, end=None, rate=None, ffmpeg_path=None):
    ffmpeg = _resolve_ffmpeg(ffmpeg_path)
    ffprobe = ffmpeg.with_name("ffprobe" + ffmpeg.suffix)
    args = [str(ffmpeg), "-nostdin", "-v", "error", "-y", "-ss", str(start), "-i", win_cli_path(source),
            "-map", "0:a:0", *_pcm_wav_options(source, ffprobe, rate)]
    if end is not None:
        if not math.isfinite(end - start) or end <= start:
            raise ValueError("无效的音频裁切范围")
        args.extend(("-t", str(end - start)))
    result = subprocess.run([*args, win_cli_path(destination)], capture_output=True,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if result.returncode:
        raise RuntimeError("音频解码失败：" + result.stderr.decode("utf-8", "replace")[-1000:])


def _native_clip(source, destination, start, end, options):
    s0 = max(0.0, float(start))
    s1 = float(end)
    if not (math.isfinite(s0) and math.isfinite(s1)) or s1 <= s0:
        raise ValueError("无效的音频裁切范围")

    sample_rate = options.get("sample_rate")
    samples = None
    if Path(source).suffix.lower() == ".wav":
        try:
            with wave.open(str(source), "rb") as wav:
                rate = wav.getframerate()
                n_channels = wav.getnchannels()
                if (wav.getcomptype() == "NONE" and wav.getsampwidth() == 2 and rate > 0 and n_channels > 0
                        and (not sample_rate or int(sample_rate) == rate)):
                    n_frames = wav.getnframes()
                    f0 = max(0, min(n_frames, round(s0 * rate)))
                    f1 = max(f0, min(n_frames, round(s1 * rate)))
                    if f1 <= f0:
                        raise ValueError("裁切范围内没有音频")
                    wav.setpos(f0)
                    samples = array("h", wav.readframes(f1 - f0))
        except (wave.Error, EOFError):
            pass
    if samples is None:
        with tempfile.TemporaryDirectory(prefix="voice_clip_") as temp:
            pcm = Path(temp) / "clip.wav"
            _decode_pcm(source, pcm, start=s0, end=s1, rate=sample_rate)
            with wave.open(str(pcm), "rb") as wav:
                n_channels = wav.getnchannels()
                rate = wav.getframerate()
                samples = array("h", wav.readframes(wav.getnframes()))
    if not samples:
        raise ValueError("裁切范围内没有音频")
    if options.get("normalize_level"):
        if sys.byteorder != "little":
            samples.byteswap()
        peak = max(map(abs, samples))
        if peak:
            ceiling = min(32767, math.floor(32768 * 10 ** (float(options.get("peak_db", -1.0)) / 20)))
            rms = math.sqrt(sum(sample * sample for sample in samples) / len(samples)) / 32768
            gain_db = min(float(options.get("max_gain_db", 18.0)),
                          max(0.0, float(options.get("target_rms_db", -20.0)) - 20 * math.log10(rms)))
            gain = min(ceiling / peak, 10 ** (gain_db / 20))
            samples = array("h", (round(sample * gain) for sample in samples))
        if sys.byteorder != "little":
            samples.byteswap()
    Path(destination).parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(destination), "wb") as wav:
        wav.setnchannels(n_channels)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(samples.tobytes())
    return Path(destination)


def boundary_offsets(adjustment):
    """Use the same per-edge precision and dead zone for cuts and STT signatures."""
    if not isinstance(adjustment, dict):
        return 0.0, 0.0

    def delta(key):
        rounded = round(float(adjustment.get(key) or 0), 4)
        return 0.0 if abs(rounded) <= 1e-4 else rounded

    return delta("left_delta"), delta("right_delta")


def _edit_intervals(review):
    intervals = review.get("partial_intervals")
    if not intervals and review.get("partial_end") is not None:
        intervals = [(review.get("partial_start") or 0.0, review["partial_end"])]
    return intervals


def stt_edit_signature(review: dict) -> str:
    def json_seconds(rounded):
        # Match JSON.stringify for whole seconds, including negative zero.
        return int(rounded) if rounded.is_integer() else rounded

    partial = review.get("label") == "partial"
    left, right = map(json_seconds, boundary_offsets(review.get("boundary_adjust")))
    if not (partial or left or right):
        return ""
    intervals = _edit_intervals(review) if partial else ()
    if not isinstance(intervals, (list, tuple)):
        intervals = ()
    pairs = []
    for interval in intervals:
        if not isinstance(interval, (list, tuple)) or len(interval) != 2:
            continue
        if any(isinstance(value, bool) for value in interval):
            continue
        try:
            a, b = map(float, interval)
        except (TypeError, ValueError, OverflowError):
            continue
        if not (math.isfinite(a) and math.isfinite(b)):
            continue
        a, b = json_seconds(round(a, 4)), json_seconds(round(b, 4))
        if b > a:
            pairs.append([a, b])
    pairs.sort()
    return json.dumps((partial, left, right, pairs), separators=(",", ":"))


def _partial_keeps_orig(orig_lo: float, orig_hi: float,
                        raw_bad: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """Subtract sorted, merged exclusions on the original sentence timeline, including extensions."""
    cursor = orig_lo
    keeps = []
    for start, end in raw_bad:
        if start >= orig_hi:
            break
        if start - cursor >= MIN_TARGET_SECONDS - 1e-9:
            keeps.append((cursor, start))
        cursor = max(cursor, end)
    if orig_hi - cursor >= MIN_TARGET_SECONDS - 1e-9:
        keeps.append((cursor, orig_hi))
    return keeps


def _audio_identity(path: Path, fallback_duration: float) -> tuple[str, float]:
    """Hash PCM frames, ignoring WAV tags and filenames; stream to bound memory."""
    checksum = hashlib.sha256()
    try:
        with wave.open(str(path), 'rb') as audio:
            checksum.update(str((audio.getnchannels(), audio.getsampwidth(), audio.getframerate())).encode())
            duration = audio.getnframes() / audio.getframerate()
            while block := audio.readframes(65536):
                checksum.update(block)
    except (wave.Error, EOFError):
        # Fall back to a file digest for audio without readable PCM frames.
        checksum = hashlib.sha256()
        with path.open('rb') as audio:
            for block in iter(lambda: audio.read(1024 * 1024), b''):
                checksum.update(block)
        duration = fallback_duration
    return checksum.hexdigest(), duration


def _effective_audio_source(batch: Path, row: dict, review: dict, orig_audio: Path,
                            adjusted: Path, *, sample_rate: int | None = None,
                            fast_clip: bool = False) -> tuple[Path, float, float, float]:
    """Return the WAV, its duration and the applied deltas for both export and STT."""
    from launcher.training_material import _resolve_stem_for_row

    duration = max(0.0, float(row.get('end') or 0) - float(row.get('start') or 0))
    original = (orig_audio, duration, 0.0, 0.0)
    left, right = boundary_offsets(review.get('boundary_adjust'))
    if not (left or right):
        return original

    stem = _resolve_stem_for_row(batch, row, orig_audio)
    diag = row.get('diagnostics') or {}
    span = diag.get('source_span') if isinstance(diag, dict) else None
    base_a, base_b = map(float, span or (row.get('start') or 0, row.get('end') or 0))
    if stem is not None and base_b > base_a:
        source, start, end = stem, max(0.0, base_a + left), base_b + right
        applied_left = start - base_a
    else:
        source, start, end = orig_audio, max(0.0, left), min(duration, duration + right)
        if start == 0.0 and end == duration:
            raise ValueError("边界裁切无效或失败：缺少母带，无法向外扩展片段")
        applied_left = start

    clip_fn = native_clip if fast_clip else write_clip
    try:
        if end - start < MIN_EDIT_SECONDS - 1e-9:
            raise ValueError(f"调整后不足 {MIN_EDIT_SECONDS:.2f} 秒")
        clip_fn(source, adjusted, start, end, normalize_level=True, sample_rate=sample_rate)
        # The requested right edge may extend beyond the end of the stem.
        _, actual_duration = _audio_identity(adjusted, end - start)
        if actual_duration < MIN_EDIT_SECONDS:
            raise ValueError(f"实际音频不足 {MIN_EDIT_SECONDS:.2f} 秒")
    except Exception as exc:
        raise ValueError(f"边界裁切无效或失败：{exc}") from exc
    applied_right = (applied_left + actual_duration) - duration
    return adjusted, actual_duration, applied_left, applied_right


def native_clip(source, destination, start, end, **options):
    """Clip with wave or FFmpeg without starting a Python worker."""
    return _native_clip(source, destination, start, end, options)


def _decoded_sequence(source, destination, intervals):
    with tempfile.TemporaryDirectory(prefix="voice_audition_") as temp:
        decoded = Path(temp) / "decoded.wav"
        _decode_pcm(source, decoded)
        duration = _fast_pcm_write_sequence(decoded, Path(destination), intervals)
        if duration is None:
            raise ValueError("解码后的音频不是可裁切的 PCM WAV")
        return duration


def write_sequence(source, destination, intervals):
    """Audition all clean pieces, slicing PCM WAVs in-process and falling back only for non-PCM."""
    intervals = list(intervals)
    fast_dur = _fast_pcm_write_sequence(Path(source), Path(destination), intervals)
    if fast_dur is not None:
        return fast_dur
    if getattr(sys, "frozen", False):
        from launcher.portable_resources import resolve_frozen_python

        python, resource, env, preamble = resolve_frozen_python()
        if not python.is_file():
            return _decoded_sequence(source, destination, intervals)
        script = (
            preamble
            + "import json,sys; from launcher.audio_export import write_sequence; "
            + "print(write_sequence(*json.loads(sys.stdin.read())))"
        )
        result = subprocess.run(
            [str(python), "-B", "-X", "utf8", "-c", script],
            input=json.dumps([str(source), str(destination), intervals], ensure_ascii=False),
            cwd=resource,
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            timeout=120,
        )
        if result.returncode:
            raise RuntimeError("保留段试听准备失败：" + (result.stderr or result.stdout)[-1000:])
        return float(result.stdout.strip().splitlines()[-1])
    try:
        import numpy as np
        import soundfile as sf
        samples, rate = sf.read(source, always_2d=True)
    except (ImportError, OSError, RuntimeError, wave.Error):
        return _decoded_sequence(source, destination, intervals)
    pieces = [samples[round(a * rate) : round(b * rate)] for a, b in intervals]
    silence = np.zeros((round(0.15 * rate), samples.shape[1]))
    audio = np.concatenate([part for i, piece in enumerate(pieces) for part in ((silence, piece) if i else (piece,))])
    sf.write(destination, audio, rate, subtype="PCM_16")
    return len(audio) / rate


def write_clip(source, destination, start, end, **options):
    if not getattr(sys, "frozen", False):
        try:
            from extractor.audio import write_clip as render

            return render(source, destination, start, end, **options)
        except ImportError:
            return _native_clip(source, destination, start, end, options)
    from launcher.portable_resources import resolve_frozen_python

    python, resource, env, preamble = resolve_frozen_python()
    if not python.is_file():
        return _native_clip(source, destination, start, end, options)
    script = (
        preamble
        + "import json,sys; from pathlib import Path; from extractor.audio import write_clip; "
        + 'a=json.loads(sys.stdin.read()); write_clip(*[Path(p) if i<2 else p for i,p in enumerate(a["args"])], **a["options"])'
    )
    payload = json.dumps({"args": [str(source), str(destination), start, end], "options": options}, ensure_ascii=False)
    result = subprocess.run(
        [str(python), "-B", "-X", "utf8", "-c", script],
        input=payload,
        cwd=resource,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        timeout=120,
    )
    if result.returncode:
        raise RuntimeError("音频裁切失败：" + (result.stderr or result.stdout)[-1000:])


def prepare_playback_wav(
    source: Path | str,
    destination: Path | str,
    *,
    start: float = 0.0,
    end: float | None = None,
    speed: float = 1.0,
    ffmpeg_path: Path | str | None = None,
) -> float:
    """Prepare a bounded, optionally speed-scaled PCM WAV for stdlib winsound playback."""
    src_path = Path(source)
    dst_path = Path(destination)
    spd = max(0.5, min(2.0, float(speed or 1.0)))
    st = max(0.0, float(start or 0.0))

    try:
        return _playback_pcm(src_path, dst_path, st, end, spd, ffmpeg_path)
    except (wave.Error, EOFError):
        with tempfile.TemporaryDirectory(prefix="voice_playback_") as temp:
            decoded = Path(temp) / "decoded.wav"
            _decode_pcm(src_path, decoded, start=st, end=end, ffmpeg_path=ffmpeg_path)
            return _playback_pcm(decoded, dst_path, 0., None, spd, ffmpeg_path)


def _playback_pcm(src_path, dst_path, st, end, spd, ffmpeg_path):
    with wave.open(str(src_path), "rb") as src:
        rate = src.getframerate()
        n_frames = src.getnframes()
        n_ch = src.getnchannels()
        width = src.getsampwidth()
        total_dur = n_frames / max(1, rate)
    en = total_dur if end is None else max(st, min(total_dur, float(end)))
    clip_dur = max(0.01, en - st)

    if abs(spd - 1.0) < 1e-3:
        dur = _fast_pcm_write_sequence(src_path, dst_path, [(st, en)])
        if dur is not None:
            return dur

    # Pitch-preserving speed adjustment via bundled FFmpeg atempo
    ff_bin = _resolve_ffmpeg(ffmpeg_path)
    if ff_bin.is_file():
        cmd = [
            str(ff_bin),
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-ss",
            f"{st:.4f}",
            "-t",
            f"{clip_dur:.4f}",
            "-i",
            win_cli_path(src_path),
            "-af",
            f"atempo={spd:.3f}",
            "-c:a",
            "pcm_s16le",
            win_cli_path(dst_path),
        ]
        res = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            timeout=30,
        )
        if res.returncode == 0 and dst_path.is_file():
            try:
                with wave.open(str(dst_path), "rb") as out_w:
                    return out_w.getnframes() / max(1, out_w.getframerate())
            except (wave.Error, EOFError, OSError):
                pass

    # Stdlib fallback: slice PCM frames and scale sample rate header for speed
    f0 = max(0, min(n_frames, round(st * rate)))
    f1 = max(f0 + 1, min(n_frames, round(en * rate)))
    with wave.open(str(src_path), "rb") as src:
        src.setpos(f0)
        raw = src.readframes(f1 - f0)
    scaled_rate = max(8000, round(rate * spd))
    with wave.open(str(dst_path), "wb") as dst:
        dst.setnchannels(n_ch)
        dst.setsampwidth(width)
        dst.setframerate(scaled_rate)
        dst.writeframesraw(raw)
    return ((f1 - f0) / max(1, rate)) / spd
