"""Transcribe a Discord voice message locally with faster-whisper (called from bot.mjs).

Audio never leaves the machine; no cloud speech-to-text is used. Optional feature:
install faster-whisper into the Python you point "voice.python" at, then set "voice.enabled": true.

Usage: python -I voice_transcribe.py [--model large-v3-turbo] [--language ja] <audio file>
Output: the last stdout line is JSON {"text", "language", "model", "device", "seconds"}; other output goes to stderr.
"""
import argparse
import json
import os
import sys
import time
from pathlib import Path

_DLL_DIRS = []


def setup_cuda_dlls() -> None:
    # os.add_dll_directory alone does not let CTranslate2 find cublas64_12.dll; put the directories on PATH
    if sys.platform != "win32":
        return
    try:
        import nvidia
        base = Path(list(nvidia.__path__)[0])
        dirs = [str(base / sub / "bin") for sub in ("cublas", "cudnn", "cuda_nvrtc", "cuda_runtime")
                if (base / sub / "bin").is_dir()]
        if dirs:
            os.environ["PATH"] = os.pathsep.join(dirs) + os.pathsep + os.environ.get("PATH", "")
            for d in dirs:
                _DLL_DIRS.append(os.add_dll_directory(d))
    except Exception:
        pass


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def transcribe(model_name: str, path: str, language: str):
    from faster_whisper import WhisperModel
    setup_cuda_dlls()
    attempts = [("cuda", "float16"), ("cpu", "int8")]
    last = None
    for device, ctype in attempts:
        try:
            model = WhisperModel(model_name, device=device, compute_type=ctype)
            # 短い音声メッセージ向け。VAD で無音を落とし、条件付けを切って繰り返しの幻覚を防ぐ
            segments, info = model.transcribe(path, language=language or None, vad_filter=True,
                                              beam_size=5, condition_on_previous_text=False)
            text = "".join(s.text for s in segments).strip()
            return text, info.language, device
        except Exception as e:  # GPU は読み込みでも推論でも落ちうる。CPU で取り直す
            last = e
            log(f"{device} で失敗（{type(e).__name__}: {e}）")
    raise last


def main() -> int:
    # -I（隔離モード）では PYTHONIOENCODING が無視され、Windows では cp932 で出てしまう。Node 側は UTF-8 で読む
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="large-v3-turbo")
    ap.add_argument("--language", default="", help="empty string = auto-detect")
    ap.add_argument("audio")
    a = ap.parse_args()
    if not Path(a.audio).is_file():
        log(f"ファイルが無い: {a.audio}")
        return 2
    t0 = time.time()
    text, lang, device = transcribe(a.model, a.audio, a.language)
    print(json.dumps({"text": text, "language": lang, "model": a.model, "device": device,
                      "seconds": round(time.time() - t0, 1)}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
